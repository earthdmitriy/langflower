---
kind: bug
owner: server
covers:
    - 'packages/server/src/workflow-call/**'
status: current
date: 2026-12-08
flaw: lifecycle
package: server
fixed: yes
---

# BUG-2026-12-08 — workflow call hangs when an agent pauses for Steer or Resume

| Field               | Value                                                                                                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-08                                                                                                                                                                                                                                                    |
| **Area**            | server · execution                                                                                                                                                                                                                                            |
| **Symptom**         | A run with no person (`langflower run`, the Workflow call node, a run driven over the Langflower MCP) never ended after the provider kept answering `finish_reason=length`: the agent showed "Retry budget exhausted; paused for Steer or Resume" and waited. |
| **Repro**           | Call a workflow whose agent's provider fails a turn with an error retrying cannot fix (fake LLM turn `{ "error": "Cannot compact history: …" }`), or exhaust the retries of a local model.                                                                    |
| **Root cause**      | The engine ended a call on Finish, run done, a quiet review gate, timeout or abort. A suspended agent is none of these: it holds the run open for a person's Steer or Resume, and the call has no person.                                                     |
| **Fix**             | `callWorkflow` watches `recovery` outputs; a `suspended` notice that no Foreman holds ends the call after the quiet window as `failed`, with `<node>: <notice text>` as the result, and interrupts the inner run.                                             |
| **Design flaw**     | The no-person contract of a call covered asks and gates but not the third way an agent waits for a person: recovery suspension.                                                                                                                               |
| **Regression test** | `tests/integration/workflow-call.test.ts` — "fails when an agent pauses for Steer or Resume, since no one can give them".                                                                                                                                     |

A run driven over the Langflower MCP has a person in principle (the UI can
resume it), so it still waits; the driver sees the `recovery` notice on the
agent's port.
