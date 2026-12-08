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

Call another **saved workflow** of the project as a tool (epic 57, tool face).
A parent agent calls the `tool` output with a task. The task goes into the
called workflow's Chat Input, the workflow runs in its own runtime and
session, and the first value that reaches its Finish node is the tool result.

Loop handle runs a chain drawn on **this** canvas; Workflow call runs a whole
other workflow, the same one `langflower run` runs
([WORKFLOW_CALL](../../../../../docs/reference/WORKFLOW_CALL.md)).

## Inputs

| Port          | Type    | Notes                                                                                                    |
| ------------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `workflowId`  | string  | The workflow to call: its file name in `.langflower/workflows/`. Blank: every call returns an error.     |
| `name`        | string  | The tool name the parent sees; `toolId` is a slug of it. Default `Workflow call`.                        |
| `description` | string  | Tells the parent what the workflow does and what to put in `task`. Blank uses a generic line.            |
| `keepSession` | boolean | Default on: each call is a session of the called workflow, which can be opened. Off: nothing is written. |

## Outputs

| Port       | Type          | Notes                                                                                                                |
| ---------- | ------------- | -------------------------------------------------------------------------------------------------------------------- |
| `tool`     | `tool-handle` | One `ToolHandle`, `longRunning`. `inputSchema` is `{ task: string }` and nothing else.                               |
| `progress` | string        | Feed role `progress`: one line when a call starts (with its session label), one when it ends (status, time, tokens). |

## Runtime rules

- **What the workflow needs.** Exactly one Chat Input and at least one Finish.
  Otherwise the call returns `Error: …` naming the problem.
- **What the parent reads.** The Finish value as text. A failure, a refusal
  or a stop is one `Error:` line. `ask_user` questions answered inside and
  tools denied inside are appended as notes. Token usage is **not** in the
  result (it is on `progress`): it is cost for the person, not context for
  the agent.
- **Review gates end the call.** When the inner run waits at a review gate
  (a person must decide), the call returns
  `Error: workflow <id> stopped at <gate>, which needs a person. Session <label> is kept; open it to continue.`
  The session stays, so a person can open it in the UI and continue there.
  Steer / bypass controls on hard gates do not count: those gates end by
  themselves. With `keepSession` off the note says it cannot be continued.
- **No person inside.** Inner `ask_user` is answered with "No person is
  available in this run. Decide yourself and state what you assumed."
  Inner permission `ask` is denied. Langflower Tools are not available inside.
- **One call at a time.** Calls queue in call order, like Loop handle.
- **No timeout.** A call ends with a Finish value, a gate, a failure, or Stop.
  Stop on the caller interrupts the inner run, which keeps what it wrote.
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
```

## Not supported yet

Wire ports (`task` in, `result` / `finish` / `error` out), answering an inner
gate from the parent (`exposeHitl`), and continuing a kept session from the
parent. See epic 57 (`docs/_work/TODO/EPICS/57-workflow-call.md`).
