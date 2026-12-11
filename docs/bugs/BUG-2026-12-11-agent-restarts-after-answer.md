---
kind: bug
owner: common-nodes
covers:
    - 'packages/common-nodes/src/ai/features/llm-session/llm-session-shell.ts'
status: current
date: 2026-12-11
flaw: lifecycle
package: common-nodes
fixed: yes
---

# BUG-2026-12-11 — Agent starts again after its answer

| Field               | Value                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-11                                                                                                                                                                                                                                                                                                                                  |
| **Area**            | execution                                                                                                                                                                                                                                                                                                                                   |
| **Symptom**         | Helper on the `teacher` workflow emitted its report (`response` → Review), then kept calling tools from the opening request. A Foreman had been holding the answer; the new turn began as soon as `accept` released it. The node should have gone idle and waited for `feedback`.                                                           |
| **Repro**           | OpenAI LLM with a Foreman on `foreman` and a Workflow call on `tools`. During the turn, `edit_node` sets the call node's `workflowId`. That refreshes the tool handle. Finish the turn and accept the held answer. The agent emits `response`, then runs the opening turn again.                                                            |
| **Root cause**      | `prepareSession` returns a new object on every context emission, and the cycle treated any new preparation as a new conversation. The tool-handle refresh was queued behind the in-flight turn (`concatMap`) and ran when that turn completed — the moment the Foreman released the answer. The opening prompt and the run had not changed. |
| **Fix**             | A rebuilt context with the same opening request and the same run keeps the history and starts no turn. The next `feedback` uses the refreshed system prelude. A new `userPrompt` or a new run still opens a fresh session.                                                                                                                  |
| **Design flaw**     | ADR-016 used "the context emitted" as "a new conversation". A tool handle emits again when its inputs change, which is not a new task. The same conflation was narrowed for live settings in BUG-2026-12-09 and remained for every other same-run rebuild.                                                                                  |
| **Regression test** | `packages/common-nodes/src/ai/features/llm-session/llm-session-shell.test.ts` — "waits for feedback when the same opening context is rebuilt"; "does not queue an opening turn when context rebuilds during the turn".                                                                                                                      |
