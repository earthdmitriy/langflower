---
kind: bug
owner: server
covers:
    - 'packages/server/src/bridge/wire-runner-handlers.ts'
    - 'packages/langflower-mcp/src/handle-tool-call.ts'
status: current
date: 2026-12-06
flaw: contract
package: server
fixed: yes
---

### BUG-2026-12-06 — A refused start request gives no answer

| Field               | Value                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-06                                                                                                                                                                                                                                                                                                                                                                                         |
| **Area**            | server · `runner.start.requested` / `runner.startNode.requested` · Langflower MCP                                                                                                                                                                                                                                                                                                                  |
| **Symptom**         | `runner_start_requested` from the Langflower MCP on `starter` timed out waiting for `runner.started`; no run and no error. The same prompt from the canvas composer started.                                                                                                                                                                                                                       |
| **Repro**           | Open a workflow whose only cluster starts at a chat input (`starter`'s Ask). Send `runner.start.requested` with a seed for the chat input.                                                                                                                                                                                                                                                         |
| **Root cause**      | `RuntimeRunner.start` skips clusters that start at a chat input and returns `false` when none is left. `beginSeededRun` dropped that `false`, and also a request while a start was busy, without an event. The composer starts through `runner.hitl.event`, which starts the chat input's cluster first.                                                                                           |
| **Fix**             | `beginSeededRun` returns why it did not start. The start handlers send `runner.start.failed` (`busy`, `session`, `chat-entry`, `missing-node`) to the requester; the `chat-entry` message names the chat inputs and says to send the first message with `runner.hitl.event`. The MCP races each refusable intent against its failure fact from one table, which replaced three copies of the race. |
| **Design flaw**     | A request whose refusal had no fact: callers could only wait for success and time out.                                                                                                                                                                                                                                                                                                             |
| **Regression test** | `tests/integration/ws/execute-chat-input.ws.test.ts` (plain Run of a chat-only graph, start from a missing node); `packages/langflower-mcp/src/handle-tool-call.test.ts` (start failure race)                                                                                                                                                                                                      |
