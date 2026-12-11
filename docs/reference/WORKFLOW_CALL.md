---
kind: reference
owner: server
covers:
    - 'packages/server/src/workflow-call/**'
    - 'packages/cli/src/run-command.ts'
status: current
---

# Workflow call (`langflower run`)

Run one saved workflow headless and get its result: the task goes into the
workflow's Chat Input, and the first value that reaches a Finish node is the
result. No UI and no port; the process exits when the call ends. A UI already
running on the same project is not touched.

Epic 57 ships one engine with three faces: the CLI (`langflower run`), and
the tool face and wire face of the `common-workflow-call` node (see
[Workflow call node](#workflow-call-node-tool-and-wire-face)).

## Command

```bash
langflower run <workflow> --input "<task>" [--json] [--timeout <s>]
langflower run <workflow> --session <id> --reply <nodeId>.<portId> [--text "…"]
```

| Flag                      | Meaning                                                                          |
| ------------------------- | -------------------------------------------------------------------------------- |
| `<workflow>`              | Workflow id: the file name in `.langflower/workflows/`                           |
| `-i, --input <text>`      | The task, pushed into the Chat Input's `message`                                 |
| `--project <dir>`         | Project folder (default: current folder)                                         |
| `--session <id>`          | Continue this session (with `--reply`)                                           |
| `--reply <nodeId.portId>` | Answer a waiting review gate                                                     |
| `--text <text>`           | Reply text, for a textarea reply                                                 |
| `--allow <tool>`          | Allow one tool whose permission is `ask` (repeatable); every other ask is denied |
| `--timeout <s>`           | Give up after this long (default 1800 s)                                         |
| `--no-session`            | Write no session file; a waiting gate then cannot be continued                   |
| `--json`                  | Print the whole outcome as one JSON object                                       |
| `--verbose`               | Report each settled output value (`node.port`) on stderr                         |

**Exit codes:** `0` finished, `1` failed, `2` needs input, `3` timeout,
`4` refused, `130` stopped (Ctrl-C: the inner run is interrupted, keeps what
it wrote, and the session is flushed).

**Output.** stdout carries only the result (the Finish value, as text), so
`$(langflower run …)` captures it. stderr gets the start line and a settle
line (workflow, session label, how it ended, elapsed), plus gates, `ask_user`
questions and denials. `--json` prints
`{ status, result, finish?, sessionId, sessionLabel, gates?, asks?, denied?, usage, elapsedMs }`
on stdout instead. `finish` is `{ nodeId, label, value }`: the first Finish
that fired and its raw value.

## What a workflow needs

The call is refused (exit `4`) before anything compiles, connects or writes
when:

- the folder is not a Langflower project (no `.langflower/`);
- the workflow is unknown (the refusal lists the workflow ids);
- the workflow does not have exactly one Chat Input (`common-chat-input`);
- the workflow has no Finish (`common-finish`).

## Review gates: exit and continue

A **review gate** is a HITL node a person must decide at: its HITL inputs do
not set `closeOnOutput` (built-in Review Gate, Chat Loop). A **steer / bypass
control** on a hard gate (`closeOnOutput: true`) is ignored: the gate ends by
itself. Chat entries are not gates.

The run **needs input** when at least one review gate has received a value
on a wired input and no reply, and the run has been silent for a short quiet
window (1 s). The CLI then flushes the session and exits `2`, listing each
gate with its `question` (the `promptFrom` value, else the value that reached
the gate) and its `replies`.

`--session <id> --reply <nodeId>.<portId>` reloads the session and pushes
the reply, built the way the composer builds it: a button sends its payload,
a textarea sends `--text` (or `{ text, files: [] }` when the input takes a
user turn). This is the restart path the UI uses (`planParkedRecovery`): the
run continues under its run id, and the agents keep their conversation. It
then runs to Finish or to the next quiet gate.

The quiet window is a heuristic: a parallel branch that stays silent for
longer than it (a slow first token) while a gate waits can be cut off.

## Asks without a person

- **`ask_user`** returns at once with "No person is available in this run.
  Decide yourself and state what you assumed." The question is listed
  (`asks`).
- **Permission `ask`** is denied unless the tool is in `--allow`. Denials are
  listed (`denied`).
- **An agent that pauses for Steer or Resume** (its retries ran out, or a
  provider failure that retrying cannot fix) ends the call as `failed`. The
  engine result is the pause text. A Foreman's pause does not end the call.
  The Workflow call node tells the parent to start a new task instead of
  steering: nobody in the call can Steer or Resume, and the session is not
  continued.
- **Langflower tools** (`workflow.*` bus intents) are not available: there
  is no bus in a headless call.

Not in phase 1: inline rounds in a terminal (TTY), `file` reply controls.

## Sessions

By default the call opens a new session of the workflow (label
`YYYY-MM-DD #n`), so the run can be opened in the UI or continued. Two
processes creating sessions at once get different labels: the store creates
the file exclusively and retries the next ordinal.

`--no-session` runs unbound: no file under `.langflower/sessions/`, node
state only in memory for the length of the call.

Continuing a session the UI has open is not guarded: both processes rewrite
the head.

## Workflow call node (tool and wire face)

The `common-workflow-call` node runs the same engine in-process. Its **tool
face** gives a parent agent one long-running tool with schema `{ task }`;
its **wire face** makes one call per value on its `task` input and puts the
raw Finish value on `result`, the Finish that fired on `finish`, and the
`Error:` line on `error`. Both faces differ from the CLI the same way:

- **No wall-clock cap on a call that is making progress.** Stop on the
  caller aborts the call (`stopped`). `langflower run` still has `--timeout`.
  The node also stalls the call (`stalled`) when the child is silent for 3
  minutes, or when recovery retries run that long with no completed tool,
  response, or Finish. Token streaming resets the silence clock. The tool
  result tells the parent to call again with a new task, which starts a
  fresh session. The CLI does not set this watchdog.
- **Permission asks.** The parent can answer an inner `ask_user`. Who
  answers a shell permission is [PERMISSION](PERMISSION.md): the person,
  or the caller's Foreman when the caller is `ask LLM`, including when
  the callee's bash is `ask`. From `langflower run`, an `ask` is denied
  unless the tool is in `--allow`, and `--allow` does not skip a Foreman.
- **Langflower Tools.** The called workflow's own wire is the bus. A parent
  does not copy its wire down and does not strip a wire the called graph
  already has. The tools edit the called workflow.
  [PERMISSION](PERMISSION.md).
- **No human gates inside.** A called workflow has no person for its review
  gates: a waiting gate is approved with its Approve button
  (`approveGates` on the request) and listed in the outcome's `approved`. A
  gate with no Approve button (Chat Loop) fails the call. The CLI does not
  do this: there a gate exits `2`.
- **Tool face: the agent answers `ask_user` inside.** A call that goes quiet
  at an inner `ask_user` is held in memory (`onHold` on the capability); the
  tool result lists the call id and each question, and the agent continues
  with `{ call, node, answer }`. Held calls stop when the parent run ends.
- **Wire face:** inner `ask_user` is answered for the agent, as in the CLI.
- **One call at a time** per node, over both faces; calls queue.
- **Tool result text.** The Finish value, or one `Error:` line. Usage goes on
  the node's `progress` output, not in the result.

**Call chains.** Each call carries the chain of workflow ids above it. A call
into a workflow already in the chain (`a → b → a`), or one that would make
the chain deeper than 3 calls, is refused at call time with status
`refused`. Wiring is never checked.

Node details: `packages/common-nodes/src/flow/workflow-call/NODE.md`.

## Usage

`usage` is the total per provider and model, summed from the `usage` log in
every node's state. For a continued session it is the total of the whole
session.

## Code

- Engine: `packages/server/src/workflow-call/run-workflow-call.ts`.
  `callWorkflow` runs a call inside a `ServerContext`; `runWorkflowCall`
  builds the context for the CLI; `workflowCallCapability` binds the
  `workflowCall` node capability (used by the bridge and by nested calls).
- Contract types (`CapabilityWorkflowCall`, `WorkflowCallOutcome`,
  `WaitingReviewGate`, …): `@langflower/node-sdk`
  (`define-reactive-node/workflow-call.ts`).
- Node: `packages/common-nodes/src/flow/workflow-call/node.ts`.
- Start path shared with the UI bridge:
  `packages/server/src/workflow-sessions/session-run-starter.ts`; session
  writes: `session-run-recorder.ts`; waiting gates:
  `waitingReviewGates` in `parked-recovery.ts`.
- Reply payloads: `resolveHitlReplyPayload` in `@langflower/node-sdk`
  (`hitl-controls.ts`), shared with the composer.
- CLI: `packages/cli/src/run-command.ts`.

Sessions in general: [SESSIONS](SESSIONS.md).
