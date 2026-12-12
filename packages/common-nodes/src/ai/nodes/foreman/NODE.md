---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/nodes/foreman/**'
    - 'packages/common-nodes/src/ai/features/foreman/**'
status: current
---

# Foreman

|              |                  |
| ------------ | ---------------- |
| **Type**     | `common-foreman` |
| **Category** | AI               |

## Summary

An agent that does no work of its own. Wire its `foreman` output into the
`foreman` input of each agent it should watch. It reads their activity as
observation turns, and can pause them, send instructions, resume them, and
accept or reject each final answer. The agent side of the relation is in
[FOREMAN](../../../../../../docs/reference/FOREMAN.md).

## Inputs

| Port           | Type        | Notes                                                                               |
| -------------- | ----------- | ----------------------------------------------------------------------------------- |
| `systemPrompt` | string      | Oversight policy. A new node shows the default policy; the protocol is always first |
| `tools`        | tool-handle | Extra tools, as on any agent                                                        |
| `steerControl` | hidden      | The operator can pause and steer the Foreman itself (ADR-032)                       |
| `foreman`      | inventory   | Another Foreman may watch it; its turns are not held for a verdict                  |

## Outputs

| Port                          | Type             | Notes                                                          |
| ----------------------------- | ---------------- | -------------------------------------------------------------- |
| `foreman`                     | `foreman-handle` | One handle; fan out to every agent this Foreman watches        |
| `reasoning` / `draftResponse` | string           | Feed streams                                                   |
| `response`                    | string           | The Foreman's note per observation turn; not sent to any agent |
| `toolLog` / `recovery`        | —                | Its control calls (`steer`, `send`, …) and their results       |

## Config

The whole agent panel (role preset, skill, session context, tool permissions,
MCP servers, limits, compaction, recovery), plus the oversight settings below.
One starting value differs: a new Foreman may `read`, `glob`, `grep` and
`ask_user` and nothing else. Only `Reset session on input` is absent: it would
forget the briefing. A node saved without a permission table follows its role
preset, which for `custom` allows every tool.

| Field                 | Default | Notes                                                   |
| --------------------- | ------- | ------------------------------------------------------- |
| `providerId`, `model` | —       | Required (unless `scriptedToolTurns` scripts it)        |
| `intervalSec`         | 180     | Observation tick; config only, not changed during a run |
| `maxArgChars`         | 200     | Tool arguments shown per call, then `…[truncated]`      |
| `maxResponseChars`    | 4000    | Held answer shown, then `…[truncated]`                  |
| `scriptedToolTurns`   | —       | Test / demo script, same format as Fake LLM             |

## Control tools

| Tool                 | Effect                                                      | Refused when                                    |
| -------------------- | ----------------------------------------------------------- | ----------------------------------------------- |
| `steer(target)`      | Pause the target now                                        | idle, or already paused                         |
| `send(target, text)` | Instructions after `steer`, or reject a held answer         | not paused by this Foreman; operator went first |
| `resume(target)`     | Continue a target this Foreman paused, without instructions | it holds an answer (`use accept or send`)       |
| `accept(target)`     | Release a held answer on the target's `response`            | no answer awaiting                              |
| `wait()`             | End the turn                                                | —                                               |

`target` is the agent's canvas title (case-insensitive), or its node id.
Every refusal is a tool result starting with `Error:`.

The turn ends on `wait()` or plain text, and by itself once `accept`, `send`
or `resume` went through and nothing else waits for the Foreman: no agent it
paused, no answer it was shown. The model is not called again just to end it.

## Observations

- One user turn per observation, in a fixed format: a block per target
  with news — status line; System prompt and Initial prompt (first time
  only); New inputs; Tool calls this turn (`(seen)` marks reported ones,
  `failed` ones that did not succeed: `error`, `exit 1`, `not run`);
  Answer awaiting acceptance. Empty sections are left out.
- Sent on the interval when there is news and the Foreman is idle; ticks
  coalesce while it works. A held answer is sent at once, or right after
  the current turn, and never dropped. A held answer left without a
  verdict gets one reminder turn.
- The session keeps earlier observations and the Foreman's own control
  calls with their results, so it does not decide an answer twice. A target
  going idle is not news by itself.
- `response` ends every turn. It is blank when the Foreman had nothing to
  say; the work log then shows no bubble.

## Prompts

`features/foreman/foreman-prompts.ts`: the fixed protocol (always before the
agent's own system prompt), the default
policy (the initial `systemPrompt`, which the author can edit), the shell-command review
prompt (allow only a read-only command whose paths stay inside the project),
and the verdict reminder.

## Not supported

- Stopping the run, or answering an agent's `ask_user`. A shell command this
  Foreman reviews is allowed only when it is read-only and project-scoped.
- A timeout that resumes a paused target on its own (the agent waits for
  the Foreman or the operator).
- Several Foremen on one agent.
