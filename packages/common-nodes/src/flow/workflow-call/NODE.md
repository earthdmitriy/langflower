---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/flow/workflow-call/**'
status: current
---

# Workflow call

|              |                        |
| ------------ | ---------------------- |
| **Type**     | `common-workflow-call` |
| **Category** | Flow                   |

## Summary

Call another **saved workflow** of the project (epic 57). Two faces on one
node and one queue:

- **Tool face:** a parent agent calls the `tool` output with a task; the
  Finish value is the tool result (text).
- **Wire face:** each value on the `task` input is one call; the Finish
  value comes out on `result` as is, the Finish that fired on `finish`, and
  a failure on `error`.

Either way the task goes into the called workflow's Chat Input and the
workflow runs in its own runtime and session.

Loop handle runs a chain drawn on **this** canvas; Workflow call runs a whole
other workflow, the same one `langflower run` runs
([WORKFLOW_CALL](../../../../../docs/reference/WORKFLOW_CALL.md)).

## Inputs

| Port          | Type                | Notes                                                                                                                                                            |
| ------------- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflowId`  | string              | The workflow to call: its file name in `.langflower/workflows/`. Blank: every call returns an error.                                                             |
| `name`        | string              | The tool name the parent sees; `toolId` is a slug of it. Default `Workflow call`.                                                                                |
| `description` | string              | Tells the parent what the workflow does and what to put in `task`. Blank uses a generic line.                                                                    |
| `keepSession` | boolean             | Default on: each call is a session of the called workflow, which can be opened. Off: nothing is written.                                                         |
| `task`        | string \| user-turn | Wire face. Each value is one call, the same value again included. Never gates start; blank is no call. Only the text of a `user-turn` is passed (files are not). |

## Outputs

| Port       | Type          | Notes                                                                                                                                              |
| ---------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool`     | `tool-handle` | One `ToolHandle`, `longRunning`. Arguments: `task` starts a call; `call` + `node` + `answer` continue a held one.                                  |
| `progress` | string        | Feed role `progress`: a line when a call starts (with its session label), each inner recovery notice, and one when it ends (status, time, tokens). |
| `result`   | any           | Wire face: the Finish value of a call that finished, with its type kept (feed role `result`).                                                      |
| `finish`   | string        | Wire face: which Finish fired, its label (else its node id). Route on it when the workflow has several.                                            |
| `error`    | string        | Wire face: the `Error:` line of a call that did not finish (failure, gate with no Approve, refusal, stop, no id).                                  |

## Runtime rules

- **What the workflow needs.** Exactly one Chat Input and at least one Finish.
  Otherwise the call returns `Error: …` naming the problem.
- **What the parent reads.** The Finish value as text. A failure, a refusal
  or a stop is one `Error:` line. Gates approved and tools denied inside are
  appended as notes. Token usage is **not** in the result (it is on
  `progress`): it is cost for the person, not context for the agent.
- **No human gates inside: review gates are approved.** A called workflow
  has no person to decide at its review gates, so when the inner run goes
  quiet at one, the call presses the gate's Approve button and goes on. The
  tool result notes it (`Review gate <label> was approved automatically`).
  A gate with no Approve button, such as Chat Loop, needs a person to type
  a reply, so it fails the call. Steer / bypass controls on hard gates do
  not count: those gates end by themselves. Put the checks that must hold
  into the called workflow (tests, a review agent), not a person.
- **Tool face: the parent agent answers `ask_user` inside.** When an inner
  agent calls `ask_user`, the call is **held**: the inner run stays open in
  memory and the tool result names the call (`call-1`, …) and each question
  with the exact arguments to answer it. The agent continues with
  `{ "call": "call-1", "node": "<asking node>", "answer": "…" }` and gets the
  next result: the Finish value, or the call held again. The agent may call
  its own `ask_user` first, so a person can weigh in. Held calls the agent
  never continues are stopped when the parent run ends.
- **Wire face: no one to ask.** Inner `ask_user` is answered with "No person
  is available in this run. Decide yourself and state what you assumed."
- **No person for a pause.** An inner agent that pauses for Steer or Resume
  (out of retries) fails the call. The tool result drops the Steer sentence
  and tells the parent to call again with a new task: a fresh session, not
  a resume. A Foreman's pause does not end the call.
- **Stall.** The node gives the call back after 3 minutes with no runner
  events, or after 3 minutes of recovery retries with no completed tool,
  response, or Finish. Streaming tokens reset the silence clock, so a long
  first generation is not cut. The result is `Error: workflow <id> stalled:
…` and the same restart sentence. The child run is cancelled; its session
  file stays and is not continued.
- **Permission asks.** The tool result does not return them. When the
  direct caller is `ask LLM`, that caller's Foreman answers the child's
  text command, including a child whose bash is `ask`, and no card opens.
  Otherwise `ask` waits for the person. `deny` on the caller refuses the
  call. `langflower run` denies an `ask` that `--allow` does not name,
  and `--allow` does not skip a Foreman. Who answers is
  [PERMISSION](../../../../../docs/reference/PERMISSION.md).
- **Langflower Tools inside.** The called workflow's own wire is the bus.
  A parent does not copy its wire onto a child, and does not strip a wire
  the called graph already has. The tools edit the called workflow, not
  the caller's canvas.
  [PERMISSION](../../../../../docs/reference/PERMISSION.md).
- **One call at a time.** Calls from both faces queue in call order, like
  Loop handle.
- **Wire failures are routed.** A wire call that does not finish emits only
  on `error`; one that finishes emits on `result` and `finish`. Asks and
  denials inside are not reported on the wire (they are in the session).
- **No wall-clock cap while the call is making progress.** A call ends with
  a Finish value, a held question (tool), a failure, a stall, or Stop.
  The node stalls after 3 minutes of silence, or 3 minutes of recovery
  retries with no completed tool, response, or Finish. Stop on the caller
  interrupts the inner run, which keeps what it wrote.
- **Calls inside calls.** The called workflow may hold its own Workflow call.
  A call into a workflow already in the chain (`a → b → a`) or deeper than
  three calls is refused when it is made, not when it is wired.
- **Sessions.** Each call is a new session of the called workflow, so an
  agent behind the Chat Input starts fresh every call.

## Graph shape

```text
Goal (Chat Input) ──► Lead.userPrompt
Lead.tools ◄── Workflow call.tool   (workflowId: kb-rag)
Lead.response ──► Finish

Goal (Chat Input).message ──► Workflow call.task   (workflowId: kb-rag)
Workflow call.result ──► Finish
Workflow call.error  ──► Preview
```

## Not supported yet

Passing files of a `user-turn`, and continuing a kept session from the
parent in a later run. Review gates inside are not shown to the person
(they are approved). A permission `ask` from the child is shown to the
person, unless the caller is `ask LLM`: then that caller's Foreman
answers, and the feed records the verdict instead of a card. See
[PERMISSION](../../../../../docs/reference/PERMISSION.md).
