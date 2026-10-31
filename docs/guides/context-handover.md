---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/features/llm-loop/handover.ts'
status: current
---

# Context handover

How an agent in Langflower starts a fresh context for itself, how the node does
it, and how to write the instructions that make the brief good. Read this
before you turn `handover` on, edit its description, or write a system prompt
for an agent that uses it.

Contract and Inspector rules live in
[LLM_NODES § Control tools](../reference/LLM_NODES.md#control-tools-handover-and-skill).
The decision is [ADR-046](../adr/046-context-handover-is-a-loop-level-control-tool.md);
the plan and its prompt references are in epic 53 (`docs/_archive/DONE/EPICS`).

## When

Use handover when one agent runs long enough that its own history gets in the
way:

- **Noise.** Dead ends, big tool results and finished sub-goals fill the
  window. The model pays for them on every round and is distracted by them.
- **A change of work.** Research is done and implementation starts, or coding is
  done and review starts. The next phase needs a different focus and often a
  different skill.

Do not use it for these, even though they look close:

| Need                                            | Use instead                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| The window is nearly full, nothing else changed | Compaction (`contextSize`); it is automatic and keeps the thread                                                   |
| A different agent should do the next part       | Sub-Agent or [Loop handle](../../packages/common-nodes/src/flow/loop-handle/NODE.md) (delegation, control returns) |
| Another agent should take over for good         | A Loop handle whose chain is not wired back to `taskResult` (one-shot transfer; end it with Finish)                |
| State must survive a restart or be shared       | Write it to a file or memory tools; handover only keeps the brief                                                  |
| The agent is stuck or unsure                    | `ask_user`; a fresh context does not fix a missing decision                                                        |

## What happens in Langflower

Two tools, `handover` and `skill`, are run by the LLM loop and not by the
harness. Both are **off by default** and appear in the Inspector tool table of
OpenAI LLM, Fake LLM and Sub-Agent only. Review, Critique and path-choice nodes
do not get them, because their completion contract is fixed.

### Switching it on

- A node offers a control tool to the model only when its `toolPermissions`
  entry is `allow` or `ask`. A missing entry means off, so saved nodes keep
  working unchanged. Role presets write `deny` explicitly.
- The project floor does not apply: a node can only tighten the floor, so a
  floor of deny could never be lifted. That is why these are not harness
  builtins.
- `ask` shows the operator a permission request whose detail is the brief
  itself, before the history is replaced. This is the way to review a brief
  (Amp offers a similar edit step).

### The call

1. The model streams a round and ends it with `handover({ task, skill? })`.
2. At the end of the round (`provider.done`), before any tool starts, the loop
   checks that `handover` is in the live inventory. If so, it keeps **only** the
   handover call. Other calls in the same message are dropped, not run, so there
   is nothing to cancel and no unanswered `tool_calls` in the history.
3. The loop checks, in order: a non-empty `task`; fewer than 3 handovers this
   turn; the permission, if `ask`; the skill, if one was passed (read by id,
   unknown or empty text is an error).
4. On any failure the call returns an ordinary error tool result. The history
   stays and the agent continues in it.
5. On success the loop emits two `toolLog` lines (the call with its brief, then
   `Context handed over`), a `historySync` chunk with the new messages, and the
   reducer action `handover.applied`. The next provider round runs on the new
   history.

### The new history

Exactly three messages:

| #   | Role   | Content                                                                               |
| --- | ------ | ------------------------------------------------------------------------------------- |
| 1   | system | The node's system prompt rebuilt with the passed skill, or with **no** selected skill |
| 2   | user   | The **first user message of the run**, unchanged                                      |
| 3   | user   | A fixed prefix (below), a blank line, then the brief                                  |

Consequences that shape how briefs must be written:

- **Only the first user message survives.** Everything the user said later in a
  chat loop is gone unless the brief restates it.
- **The skill is replaced, never inherited.** Omitting `skill` means the new
  context has none. The skill list block, if enabled, stays.
- **Files are as the old context left them.** The new context did not lose disk
  state, only memory of it.
- **The call that produced the handover is not in the new history.** There is no
  dangling tool call.

The prefix the new context sees before the brief:

> You handed over from your previous context to this one. The brief below was
> written by that earlier you, and it is all you remember: everything said and
> every tool result before it is gone. The user request above still stands.
> Build on the earlier work and do not repeat what the brief says is done. Files
> and other state are as that context left them; re-read a file when you need
> its exact content.

### Limits and edges

| Rule               | Behaviour                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| Handovers per turn | 3. A turn is one loop run (one `userPrompt` or `feedback` value)                                       |
| Iterations         | Not reset. `maxIterations` still ends a turn, so a handover loop is bounded twice                      |
| Pause and Steer    | Pause aborts the stream before the round ends, so a handover that finishes streaming later never lands |
| State and resume   | `historySync` makes the session history, and the saved `{ history, runId }`, the short one             |
| Compaction         | Independent. Compaction also emits `historySync`; both can happen in one run                           |
| Sub-Agent          | One transcript across invokes: "first user message" is the first task the parent sent                  |
| Feed               | The UI keeps the old messages; only the model forgets them                                             |
| `skill` tool       | Returns the skill text as the result and keeps the history. Same reader as the handover `skill`        |

## The process, for the agent

This is what the tool description teaches, in the order an agent should think.

1. **Decide.** Hand over at a seam: a sub-goal is finished and the next one
   needs different detail. Do not hand over in the middle of a step, to escape a
   hard problem, or only because the conversation is long.
2. **Gather.** Before writing, list what the next phase needs: the objective,
   what the user asked since the first message, what is done and where, what was
   decided and rejected, the exact facts that exist only in tool output, what is
   open, the next action, how to verify.
3. **Write the brief.** Eight parts, in order:
    1. **Goal**: one concrete objective and how it serves the original request.
    2. **User requirements**: every instruction given after the first message.
    3. **Done**: finished and verified work, files changed with their state
       (saved, uncommitted, untested).
    4. **Decisions**: what was chosen and why, and what was rejected or tried and
       abandoned.
    5. **Facts to keep**: paths with their role, identifiers, working commands,
       exact values known only from tool output. Quote decisive lines, never long
       output.
    6. **Open issues**: unresolved bugs, risks, unchecked assumptions, questions.
    7. **Next step**: the first action, then the rest in order.
    8. **Finish line**: how to know it is done and how to verify; what not to
       touch.
4. **Choose a skill** for the next phase, or none.
5. **Self-check.** Could someone who read only the original request and this
   brief continue without asking anything? If not, add what is missing.
6. **Call `handover` alone.** The call is terminal.

Rules of thumb: keep a detail when unsure; drop raw tool results and dead-end
exploration; name a path instead of copying content that a file can give back.

## Writing the instructions

Three places carry instructions. Keep each to its job.

| Place              | Job                                                               | Where to edit                                                            |
| ------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Tool description   | Teach when, when not, and how to write the brief; give examples   | `HANDOVER_DESCRIPTION` in `llm-loop/handover.ts` (applies to every node) |
| Brief prefix       | Tell the new context it is continuing, not starting over          | `HANDOVER_BRIEF_PREFIX` in the same file                                 |
| Node system prompt | Define the phases and the seams where this agent should hand over | The agent's `systemPrompt` input or role preset (per workflow)           |

Guidelines drawn from how other tools brief a fresh context
(see [Background](#background-how-others-do-it)):

- Write the brief as **a delegation brief to a capable colleague** who has read
  only the original request: objective, boundaries, expected result.
- Make the goal **one concrete next step**, not a theme.
- **Recall before precision.** Missing a fact costs more than carrying one extra
  line. Trim noise, not facts.
- **State what not to redo.** It is the cheapest guard against duplicated work.
- Put **numbers and names verbatim**; summaries lose them.
- Give a **good and a bad example**. The bad one should be plausible
  ("Implement it.").
- Keep the **seam** in the system prompt, because the description cannot know
  your workflow.

A system-prompt fragment for a two-phase agent (this is the one the
`Pattern - Context handover` skeleton uses, shortened):

```text
You work in two phases.
Phase 1, investigate: use read, glob and grep. Do not change files.
Phase 2, change: make the requested change.
When phase 1 is done, call handover once, alone. Its task must be a complete
brief for yourself: the goal, what you found with file paths, decisions and why,
what is done, the exact next step and how to verify it. After the handover you
remember nothing else. Do not hand over in the middle of a phase.
```

Tune by reading real briefs in the feed (the call line shows the full brief). A
thin brief means tighten the system prompt or switch the tool to `ask` while
you tune.

## Failure modes

| Symptom                                           | Cause                                                          | Fix                                                                    |
| ------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------- |
| The new context redoes finished work              | Brief has no "Done" or does not say what not to redo           | Require Done and boundaries in the system prompt                       |
| The agent ignores a user preference given earlier | It was said after the first message and not restated           | Brief part 2; add a line to the system prompt                          |
| The agent works from stale file knowledge         | Brief described file content instead of path and state         | Name paths; tell it to re-read what it edits                           |
| The agent hands over too often                    | No seam defined; description alone is weak for the workflow    | Define phases; keep `handover` on `ask`; the per-turn limit is 3       |
| A handover returns an error                       | Empty task, unknown skill, limit reached, or permission denied | Read the result; the context is unchanged, so continue or fix the call |
| Nothing happens, tool not offered                 | Node permission is missing or `deny`                           | Allow it in the Inspector tool table                                   |
| Handover does not land after Pause                | By design; a paused node does nothing                          | Resume or Steer, the agent may call it again                           |

## Background: how others do it

Checked 2026-10-30. Treat the Codex wording as secondhand (a community copy).

- **Compaction is lossy; handoff extracts.** Amp replaced summarizing with a
  handoff: you state a goal, the tool extracts what that goal needs into a
  starting prompt, and you review it
  ([Amp](https://ampcode.com/news/handoff)). Langflower follows the same idea,
  with the agent as the author and `ask` as the review step.
- **What a handoff summary contains.** The Codex CLI compaction prompt asks for a
  "handoff summary for another LLM that will resume the task": progress and
  decisions, constraints and user preferences, remaining work with next steps,
  critical data and references; it prefixes the result so the resuming model
  builds on the work and does not repeat it. OpenCode and Claude Code ask for
  done, in progress, files, next steps, constraints and decisions with
  rationale
  ([compaction prompts](https://gist.github.com/badlogic/cd2ef65b0697c4dbe2d13fbecb0a0a5f)).
- **Preserve and discard.** Keep architectural decisions, unresolved bugs and
  implementation details; drop raw tool output; tune for recall first, then
  precision. Notes outside the window and sub-agents with clean windows are the
  other two tools for long runs
  ([Anthropic](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)).
- **A brief is a delegation.** A task description needs an objective, an output
  format, tool guidance and boundaries; one-line briefs cause duplicated work and
  gaps ([Anthropic](https://www.anthropic.com/engineering/multi-agent-research-system)).

Not yet measured against a real model: the description is built from these
sources, not tuned on transcripts.

## Done when

- The agent hands over only at a seam, and the feed shows a brief with all eight
  parts.
- The first answer after a handover builds on the brief without redoing finished
  work or asking the user for something already said.
- You can point at the part of the brief that carried each fact the new context
  used.

## See also

- [LLM_NODES § Control tools](../reference/LLM_NODES.md#control-tools-handover-and-skill)
- [ADR-046](../adr/046-context-handover-is-a-loop-level-control-tool.md)
- Skeleton workflow `Pattern - Context handover`
- [LLM_NODES § Context compaction](../reference/LLM_NODES.md#context-compaction)
