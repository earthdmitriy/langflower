---
kind: bug
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/features/llm-loop/**'
status: current
date: 2026-12-11
flaw: recovery
package: common-nodes
fixed: yes
---

# BUG-2026-12-11b — Workflow call retries a truncation it cannot compact

| Field               | Value                                                                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-11                                                                                                                                                                                                                                                                                                                  |
| **Area**            | execution                                                                                                                                                                                                                                                                                                                   |
| **Symptom**         | Teacher's Workflow call of `wf-writer-eval` stayed on `Workflow_call` for about 33 minutes. The child kept hitting `finish_reason=length`. Compaction reported that the protected prefix already exceeded the budget, then the model generated again. The parent could not restart until the retry budget ended.            |
| **Repro**           | Call a workflow whose agent uses a small context and a local model that spends the output budget on reasoning. The history's system, latest user, and tools already need more tokens than the compaction budget.                                                                                                            |
| **Root cause**      | Truncation recovery tried to compact, and on failure kept `kind: 'output-truncated'`. The structural `Cannot compact history:` failure only skips retries when its own kind is `protocol`. Each retry was another full generation. The workflow-call node has no timeout, and `progress` did not show the recovery notices. |
| **Fix**             | That compaction failure suspends once. The Workflow call node also stalls after 3 minutes of silence or of recovery retries with no completed tool, response, or Finish, and tells the parent to start a new task.                                                                                                          |
| **Design flaw**     | A called workflow treated "paused for Steer" as something the parent could not act on, and a length retry as always worth another generation. The parent is blocked inside the tool until the call returns, so a doomed retry streak is a hang.                                                                             |
| **Regression test** | `packages/common-nodes/src/ai/features/llm-loop/run-agent-loop.test.ts` — "suspends once when truncation cannot compact history". `tests/integration/workflow-call.test.ts` — stall on silence, stall on a retry streak, a completed tool resets the streak.                                                                |
