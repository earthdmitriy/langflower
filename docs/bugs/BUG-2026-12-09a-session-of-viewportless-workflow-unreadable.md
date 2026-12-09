---
kind: bug
owner: server
covers:
    - 'packages/server/src/workflow/workflow-document.ts'
    - 'packages/server/src/workflow-sessions/workflow-session-store.ts'
status: current
date: 2026-12-09
flaw: boundary-parsing
package: server
fixed: yes
---

# BUG-2026-12-09a — the session of a workflow without a viewport cannot be read back

| Field               | Value                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Date**            | 2026-12-09                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Area**            | server                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Symptom**         | A workflow loaded and ran, but every session action then failed with `NOT_FOUND` "No workflow session …", the server log repeated "workflow session failed", and switching to another workflow timed out until the page reloaded and the server restarted.                                                                                                                                                            |
| **Repro**           | Write a workflow file in `.langflower/workflows/` whose `graph` has no `viewport` (for example String → Preview). Load it, press Run, then Stop, then load another workflow.                                                                                                                                                                                                                                          |
| **Root cause**      | `parseWorkflowDocument` cast the on-disk `graph` to `WorkflowPersistedGraph` without checking it, so a graph with no `viewport` reached the session as if it had one. The session store wrote that snapshot as is, but its own parser required a valid `viewport` and rejected the file as `CORRUPT` "Session fields are incomplete". The lookup by session id skips corrupt files, so `read()` returned `NOT_FOUND`. |
| **Fix**             | `parseWorkflowDocument` now gives a missing or malformed `graph.viewport` the default viewport (`DEFAULT_WORKFLOW_VIEWPORT`, origin at 100% zoom), so every parsed document satisfies `WorkflowPersistedGraph`. The session store parses snapshots with the same function and no longer checks the viewport itself, so it reads back what it writes, including session files already on disk without a viewport.      |
| **Design flaw**     | Two parsers for the same document disagreed: the loader trusted a cast, the store validated. The boundary parse must produce the type it claims, and every reader of that document must go through it.                                                                                                                                                                                                                |
| **Regression test** | `packages/server/src/workflow-sessions/workflow-session-store.test.ts` (load → write → read, and a stored snapshot without viewport); `tests/integration/ws/workflow-sessions.ws.test.ts` ("keeps the session of a workflow file without a viewport").                                                                                                                                                                |
