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

| Port       | Type          | Notes                                                                                                                |
| ---------- | ------------- | -------------------------------------------------------------------------------------------------------------------- |
| `tool`     | `tool-handle` | One `ToolHandle`, `longRunning`. Arguments: `task` starts a call; `call` + `reply` (+ `text`) continue a held one.   |
| `progress` | string        | Feed role `progress`: one line when a call starts (with its session label), one when it ends (status, time, tokens). |
| `result`   | any           | Wire face: the Finish value of a call that finished, with its type kept (feed role `result`).                        |
| `finish`   | string        | Wire face: which Finish fired, its label (else its node id). Route on it when the workflow has several.              |
| `error`    | string        | Wire face: the `Error:` line of a call that did not finish (gate, failure, refusal, stop, no `workflowId`).          |

## Runtime rules

- **What the workflow needs.** Exactly one Chat Input and at least one Finish.
  Otherwise the call returns `Error: …` naming the problem.
- **What the parent reads.** The Finish value as text. A failure, a refusal
  or a stop is one `Error:` line. Tools denied inside are appended as notes.
  Token usage is **not** in the result (it is on `progress`): it is cost for
  the person, not context for the agent.
- **Tool face: the parent agent decides inside.** When the inner run goes
  quiet at a review gate or an inner agent's `ask_user`, the call is **held**:
  the inner run stays open in memory and the tool result names the call
  (`call-1`, …), each waiting gate with its question, and each question. Every
  item lists the exact `reply`: `<node>.<port>` for a gate (a button takes no
  text, a textarea takes `text`), `<node>` for a question (the answer in
  `text`). The agent continues with `{ "call": "call-1", "reply": "…",
"text": "…" }` and gets the next result: the Finish value, or the call held
  again. A reply that matches nothing keeps the call held and says why. The
  agent may call its own `ask_user` first, so a person can weigh in. Held
  calls the agent never continues are stopped when the parent run ends.
  Steer / bypass controls on hard gates do not count: those gates end by
  themselves.
- **Wire face: a gate ends the call.** No agent is on the wire to decide, so
  a waiting review gate puts
  `Error: workflow <id> stopped at <gate>, which needs a person. Session <label> is kept; open it to continue.`
  on `error` (with `keepSession` off: it cannot be continued). Inner
  `ask_user` is answered with "No person is available in this run. Decide
  yourself and state what you assumed."
- **No person inside.** Inner permission `ask` is denied. Langflower Tools
  are not available inside. An inner agent that pauses for Steer or Resume
  (out of retries) fails the call: no one can steer or resume it.
- **One call at a time.** Calls from both faces queue in call order, like
  Loop handle.
- **Wire failures are routed.** A wire call that does not finish emits only
  on `error`; one that finishes emits on `result` and `finish`. Asks and
  denials inside are not reported on the wire (they are in the session).
- **No timeout.** A call ends with a Finish value, a held decision, a gate
  (wire), a failure, or Stop.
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

Goal (Chat Input).message ──► Workflow call.task   (workflowId: kb-rag)
Workflow call.result ──► Finish
Workflow call.error  ──► Preview
```

## Not supported yet

Showing inner gates and asks to the person in the caller's composer
(`exposeHitl: true`), passing files of a `user-turn`, and continuing a kept
session from the parent in a later run. See epic 57 (`docs/_work/TODO/EPICS/57-workflow-call.md`).
