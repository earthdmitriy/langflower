---
kind: bug
owner: common-nodes
covers:
    - 'packages/common-nodes/src/hitl/chat-loop/**'
status: current
date: 2026-12-09
flaw: lifecycle
package: common-nodes
fixed: yes
---

# BUG-2026-12-09b — a blank Chat Loop reply leaves the agent and the loop waiting

| Field               | Value                                                                                                                                                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-09                                                                                                                                                                                                                         |
| **Area**            | execution · HITL                                                                                                                                                                                                                   |
| **Symptom**         | In the live-edit real-model check (2026-12-06), an empty reply sent to `starter`'s Chat Loop over the Langflower MCP was taken; the agent never answered, and the loop waited for an agent turn that never came.                   |
| **Repro**           | Agent ⇄ Chat Loop; when the loop waits, send `runner.hitl.event` with payload `""` (or only spaces) to its `message` input.                                                                                                        |
| **Root cause**      | Chat Loop passed on the first reply, blank or not, and closed its wait. The LLM session cycle skips a blank feedback turn (`isBlankTurn`), so no agent turn came to reopen the wait. The UI blocks an empty Send; the bus did not. |
| **Fix**             | Chat Loop filters replies with the same `isBlankTurn` the agent uses: a blank reply (no text, even with files) is ignored and the loop keeps waiting.                                                                              |
| **Design flaw**     | Two ends of one loop judged "blank" separately: the sender's guard lived only in the UI, and the receiver's rule lived only in the agent.                                                                                          |
| **Regression test** | `packages/common-nodes/src/hitl/chat-loop/node.test.ts` — "ignores a blank reply…"; `tests/integration/ws/execute-hitl-inputs.ws.test.ts` — "ignores a blank reply and takes the next one with text".                              |
