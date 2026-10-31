---
kind: guide
owner: common-nodes
covers:
    - 'packages/common-nodes/src/flow/loop-handle/**'
status: current
---

# Loop handle

|              |                      |
| ------------ | -------------------- |
| **Type**     | `common-loop-handle` |
| **Category** | Flow                 |

## Summary

A **call/return boundary** on the canvas (epic 52). A parent agent calls the
`tool` output as a tool. Each call is emitted on `task`, runs whatever chain
the author drew, and the first value that reaches `taskResult` is returned to
the parent as the tool result.

`common-sub-agent` is the special case "handle + one LLM node". With the
handle the body between `task` and `taskResult` is ordinary canvas nodes, so
it can be extended with more agents, review gates, test gates, branches and
merges. The agent chooses when, how often, and with what task to call the
pipeline. The author chooses its shape.

## Inputs

| Port          | Type   | Notes                                                                                                                                                          |
| ------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | string | Single line. The tool name the parent sees. `toolId` is a slug of it. Default `Loop handle`. A repeated name on one `tools` wire gets an index (`name_2`).     |
| `description` | string | Multiline. Tells the parent what the pipeline does and what to put in `task`. Blank uses a generic line.                                                       |
| `taskResult`  | string | **Turn input** (`merge`, default `''`), like LLM `feedback`: it never gates start. Wire the end of the chain here. The first value after a call is its result. |

## Outputs

| Port     | Type          | Notes                                                                                                          |
| -------- | ------------- | -------------------------------------------------------------------------------------------------------------- |
| `tool`   | `tool-handle` | One `ToolHandle`, `longRunning`. `inputSchema` is `{ task: string }` and nothing else.                         |
| `task`   | string        | One emission per call, feed role `progress`.                                                                   |
| `result` | string        | Hidden passthrough of `taskResult`. It keeps `taskResult` pulled so the chain is demanded (see Runtime rules). |

## Runtime rules

- **One call at a time.** Calls queue in call order. A round of parallel tool
  calls from the parent therefore runs one after another and every call gets its
  own result. Concurrency comes from topology (several handles, or fan-out
  inside the chain), not from the handle.
- **Exactly one value per call.** The first value on `taskResult` after the
  `task` emission completes the call. The handle cannot tell a late second value
  from the next call's answer, so the chain must deliver one value per call. To
  wait for several branches, join them before `taskResult` with a node that waits
  for all of them (`common-concat` has `multi: 'zip'`). `common-merge` is not a
  join: it emits once per branch, so the fastest branch wins.
- **`task` is emitted only for a call.** Nothing is emitted at start, on a
  partial start of a chain node, or on a replay. Values replayed by a port on
  subscribe are dropped.
- **No timeout, no cancel.** A call ends when a value arrives or when the user
  presses Stop. Stop settles the pending and queued calls with an error string
  and tears the graph down. A stuck chain holds the parent until the user steers
  it or presses Stop. A caller abort also settles the call.
- **Demand.** Nothing pulls on `taskResult` until a call runs, and the chain
  only runs when it is pulled. The hidden `result` output keeps `taskResult`
  subscribed so `task` has a subscriber. Do not remove it.
- **Sessions.** An LLM node wired to `task` through `userPrompt` starts a fresh
  session per call. Wire `task` into `feedback` to keep a conversation across
  calls. An in-flight call is not persisted.
- **Chain rules.** Do not put a node that ends the run (for example
  `common-finish`) in the chain. Nodes with a cursor (`common-repeat`,
  `common-checkpoint`, `common-loop`) keep their state between calls.
- **Control.** Every LLM node in the chain has its own composer tab. The user
  can pause or steer any of them. Pausing the parent does not pause the chain
  ([LLM_NODES § Control scope](../../../../../docs/reference/LLM_NODES.md#control-scope-stop-pause-steer-asks)).

## Graph shape

```text
Parent.tools ◄── Loop handle.tool
Loop handle.task ──► Worker.userPrompt
Worker.response ──► Reviewer.userPrompt
Reviewer.response ──► Loop handle.taskResult
```

Nested handles work: a chain agent may hold another handle's `tool`. A handle
reachable from its own chain waits forever on its own queue, so do not draw it.

The caller does not have to be an agent. `common-tool-invoke` calls one wired
tool with JSON args and no model, so a trigger can drive the pipeline:
`Tool invoke.tools ◄── handle.tool`, `args = {"task": "…"}`, and the chain's
answer comes out of `Tool invoke.result`. That is a loop without an agent
(covered by a unit test). Any node that can hold a `tool` is a possible caller,
so a cycle check keyed on agents alone would miss this case.

## Decision router: several handles on one agent

To let an agent **choose among pre-defined paths**, wire several loop handles
into the same agent's `tools`. Each handle is one path (its own drawn chain);
`name` and `description` tell the agent when to pick it; the agent's tool call
is the routing decision. There is no router node, and agents do not get
configurable output ports ([ADR-047](../../../../../docs/adr/047-routes-and-transfers-are-loop-handles-not-configurable-agent-outputs.md)).

```text
                 ┌─tools◄── [Handle: Billing]   ──task──► billing chain ──► taskResult
Triage agent ────┼─tools◄── [Handle: Technical] ──task──► tech chain    ──► taskResult
                 └─tools◄── [Handle: Sales]     ──task──► sales chain   ──► taskResult
```

- One chain per handle. A node shared by two chains would feed both
  `taskResult` inputs.
- Give each handle a distinct `name`; equal names get an index suffix the model
  cannot tell apart.
- When the chain ends in `taskResult`, the chosen path's result returns to the
  agent as the tool result, so it can answer, call another path, or answer
  without calling any. A path may also **not** return; see the next section.
- `common-switch` routes on a value you compute; handles route on the agent's
  judgement. A unit test covers two handles with their own chains.

## One-shot transfer of control (no return)

Nothing forces a chain back into `taskResult`. Leave it unwired and the call
becomes a **one-shot transfer**: the handle emits `task`, the chain runs, and
the calling agent never gets a result.

```text
Main agent ─tools◄── [Handle: Escalate] ──task──► specialist ──► Finish
                          (taskResult not wired)
```

What happens (covered by `tests/integration/ws/execute-loop-handle-transfer.ws.test.ts`):

- The specialist answers and owns the rest of the run. Its first frame closes
  the caller's work-log card.
- The calling agent stays blocked on that one tool call. It never resumes, so it
  never answers again, and a later message sent to it would queue behind the
  pending call.
- The run ends only when something ends it: a **Finish** node on the chain, or
  Stop. Then the pending call settles with the `stopped` error text. Without a
  Finish (or a node that owns the conversation, such as a chat loop), the run
  hangs.
- No timeout applies (`longRunning`). Further calls to the same handle queue
  behind the pending one, so a transfer handle is a one-time exit.
- Use a handle that returns when the agent should continue afterwards; use a
  transfer when the specialist should finish the job. Mixing is fine: one
  agent can hold both kinds, as long as each handle is one or the other.

## Not supported

Swarm messaging, a transfer that leaves the calling agent free to continue,
concurrent calls, a per-call timeout, typed
arguments beyond `task`, and runtime-created agents. See
epic 52 (`docs/_archive/DONE/EPICS/52-loop-handle.md`).
