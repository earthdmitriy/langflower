---
kind: bug
owner: mcp
covers:
    - 'packages/langflower-mcp/src/mcp-exposure-policy.ts'
    - 'packages/langflower-mcp/src/handle-tool-call.ts'
status: current
date: 2026-12-12
flaw: allowlist
package: mcp
fixed: yes
---

# BUG-2026-12-12 — Arrange from MCP never moves a node

| Field               | Value                                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-12                                                                                                                                                                                                                                  |
| **Area**            | execution                                                                                                                                                                                                                                   |
| **Symptom**         | `editor_arrange_requested` failed on every workflow with `Unknown inbound bus event: editor.updateNodes`. The canvas did not move.                                                                                                          |
| **Repro**           | Connect Langflower MCP to a running instance, load a workflow, call `editor_arrange_requested`.                                                                                                                                             |
| **Root cause**      | The wait map points `editor.arrange.requested` at `editor.updateNodes`, and the tool refuses any wait target that is not in `OBSERVE_EVENT_KEYS`. That broadcast was not on the list, so the call threw before the server applied a layout. |
| **Fix**             | `editor.updateNodes` is an observe event. Arrange waits on it, and `wait_event` can name it. Other `editor.*` intents stay unexposed.                                                                                                       |
| **Design flaw**     | A wait target and the observe allowlist were two lists that could disagree. The arrange tool was exposed while the only event that confirms it was treated as unknown.                                                                      |
| **Regression test** | `packages/langflower-mcp/src/mcp-exposure-policy.test.ts` — "every action wait event is an observe key".                                                                                                                                    |
