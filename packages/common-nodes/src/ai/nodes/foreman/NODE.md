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

| Port           | Type        | Notes                                                                         |
| -------------- | ----------- | ----------------------------------------------------------------------------- |
| `systemPrompt` | string      | Oversight policy. Empty uses the default policy; the protocol is always first |
| `tools`        | tool-handle | Optional extra tools; harness builtins are dropped except `ask_user`          |
| `steerControl` | hidden      | The operator can pause and steer the Foreman itself (ADR-032)                 |
| `foreman`      | inventory   | A Foreman may itself be watched                                               |

## Outputs

| Port                          | Type             | Notes                                                          |
| ----------------------------- | ---------------- | -------------------------------------------------------------- |
| `foreman`                     | `foreman-handle` | One handle; fan out to every agent this Foreman watches        |
| `reasoning` / `draftResponse` | string           | Feed streams                                                   |
| `response`                    | string           | The Foreman's note per observation turn; not sent to any agent |
| `toolLog` / `recovery`        | —                | Its control calls (`steer`, `send`, …) and their results       |

## Config

| Field                 | Default | Notes                                                   |
| --------------------- | ------- | ------------------------------------------------------- |
| `providerId`, `model` | —       | Required (unless `scriptedToolTurns` scripts it)        |
| `intervalSec`         | 30      | Observation tick; config only, not changed during a run |
| `maxArgChars`         | 200     | Tool arguments shown per call, then `…[truncated]`      |
| `maxResponseChars`    | 4000    | Held answer shown, then `…[truncated]`                  |
| `maxIterations`       | 100     | Tool-loop cap per observation turn                      |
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

## Observations

- One user turn per observation, in a fixed format: a block per target
  with news — status line; System prompt and Initial prompt (first time
  only); New inputs; Tool calls this turn (`(seen)` marks reported ones);
  Answer awaiting acceptance. Empty sections are left out.
- Sent on the interval when there is news and the Foreman is idle; ticks
  coalesce while it works. A held answer is sent at once, or right after
  the current turn, and never dropped. A held answer left without a
  verdict gets one reminder turn.
- The session keeps earlier observations (the Foreman remembers), not its
  own control calls; the status line says who paused a target.

## Prompts

`features/foreman/foreman-prompts.ts`: the fixed protocol, the default
policy (replaced by a non-empty `systemPrompt`), and the verdict reminder.

## Not supported

- Stopping the run, answering an agent's `ask_user` or permission asks.
- A timeout that resumes a paused target on its own (the agent waits for
  the Foreman or the operator).
- Several Foremen on one agent.
